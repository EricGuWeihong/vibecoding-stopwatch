import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { dirname, posix, resolve, win32 } from 'node:path'
import { promisify } from 'node:util'

import { assertHighEntropyToken } from './token.js'

const execFileAsync = promisify(execFile)

export const TOKEN_FILE_NAME = 'deepseek-harness-companion.token'
const MAX_TOKEN_FILE_BYTES = 512
const ACL_TOOL_TIMEOUT_MS = 15_000

export interface TokenFilePathOptions {
  readonly platform?: NodeJS.Platform
  readonly homeDirectory?: string
  readonly environment?: Readonly<Record<string, string | undefined>>
}

/** The same private file the Bridge reads through `deepseek-harness-companion.json`. */
export function defaultTokenFilePath(options: TokenFilePathOptions = {}): string {
  const platform = options.platform ?? process.platform
  const environment = options.environment ?? process.env
  const home = options.homeDirectory ?? homedir()
  if (platform === 'win32') {
    const local = environment.LOCALAPPDATA
    if (!local) throw new Error('LOCALAPPDATA is required to locate the companion token file')
    return win32.join(local, 'VibeCoding', TOKEN_FILE_NAME)
  }
  if (platform === 'darwin') return posix.join(home, 'Library', 'Application Support', 'VibeCoding', TOKEN_FILE_NAME)
  return posix.join(environment.XDG_CONFIG_HOME ?? posix.join(home, '.config'), 'vibecoding', TOKEN_FILE_NAME)
}

/**
 * Windows PowerShell from the system directory, by full path. Throws when the
 * system root is unknown or malformed: a bare command name would be looked up
 * on PATH, which is no place to find the tool that vouches for a secret.
 */
export function systemPowerShellPath(environment: Readonly<Record<string, string | undefined>> = process.env): string {
  const systemRoot = environment.SystemRoot ?? environment.SYSTEMROOT ?? environment.windir ?? environment.WINDIR
  if (!systemRoot || !/^[A-Za-z]:\\[^<>:"|?*\u0000-\u001f]*$/u.test(systemRoot) || systemRoot.split('\\').includes('..')) {
    throw new Error('the Windows system directory is unknown (SystemRoot); the token file permissions cannot be checked')
  }
  return win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/**
 * Exit 0 only when, for the file and (if given) its directory, the owner is the
 * current user or Administrators and every Allow entry names the current user,
 * SYSTEM or Administrators. Owner and entries are read as SIDs directly, so no
 * account name is ever translated (which can be slow or fail off the domain).
 * Paths travel in environment variables, never in the command text.
 * Exit codes: 21 owner, 22 access entry, 23 the check itself failed; 31-33 the
 * same for the directory.
 */
export function windowsPrivateAclScript(): string {
  const check = (variable: string, base: number) => [
    `$p=$env:${variable}`,
    'if ($p) {',
    'try {',
    '$acl=Get-Acl -LiteralPath $p',
    `if ($acl.GetOwner($sid).Value -notin @($currentSid,'S-1-5-32-544')) { exit ${base + 1} }`,
    "$bad=@($acl.GetAccessRules($true,$true,$sid) | Where-Object { $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin $allowedSids })",
    `if ($bad.Count -gt 0) { exit ${base + 2} }`,
    // Only the exception type leaves the script: a message could repeat the path.
    `} catch { [Console]::Error.Write($_.Exception.GetType().FullName); exit ${base + 3} }`,
    '}',
  ].join('; ')
  return [
    "$ErrorActionPreference='Stop'",
    '$sid=[System.Security.Principal.SecurityIdentifier]',
    '$currentSid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    "$allowedSids=@($currentSid,'S-1-5-18','S-1-5-32-544')",
    check('VIBECODING_PRIVATE_FILE_PATH', 20),
    check('VIBECODING_PRIVATE_DIRECTORY_PATH', 30),
  ].join('; ')
}

async function assertWindowsPrivateAcl(path: string, directory: string | null): Promise<void> {
  const environment = { ...process.env }
  // A PowerShell 7 parent leaves module paths that break Windows PowerShell's Get-Acl.
  delete environment.PSModulePath
  environment.VIBECODING_PRIVATE_FILE_PATH = path
  if (directory === null) delete environment.VIBECODING_PRIVATE_DIRECTORY_PATH
  else environment.VIBECODING_PRIVATE_DIRECTORY_PATH = directory
  const powershell = systemPowerShellPath()
  try {
    await execFileAsync(powershell, ['-NoProfile', '-NonInteractive', '-Command', windowsPrivateAclScript()], {
      encoding: 'utf8', timeout: ACL_TOOL_TIMEOUT_MS, windowsHide: true, env: environment,
    })
  } catch (error) {
    const { code, stderr, killed } = error as { code?: unknown; stderr?: unknown; killed?: unknown }
    const reason = typeof stderr === 'string' && /^[A-Za-z0-9_.]{1,120}$/u.test(stderr.trim()) ? `: ${stderr.trim()}` : ''
    const subject = typeof code === 'number' && code >= 30 ? 'the directory of the companion token file' : 'companion token file'
    throw new Error(`${subject} must be accessible only to the current Windows user${
      typeof code === 'number' ? ` (ACL check exit ${code}${reason})`
        : killed === true ? ' (ACL check timed out)' : ' (ACL check could not run)'}`)
  }
}

export interface ReadTokenFileOptions {
  /** Test seam: the platform whose access rules apply. Defaults to the running platform. */
  readonly platform?: NodeJS.Platform
  /**
   * Also require the containing directory to be private. Defaults to true for
   * any path other than the default one: whoever can write a directory can
   * replace a file in it, and only the default directory is created by the
   * companion's own tooling.
   */
  readonly checkDirectory?: boolean
}

function isDefaultTokenFile(path: string): boolean {
  try {
    return resolve(path) === resolve(defaultTokenFilePath())
  } catch {
    return false
  }
}

/**
 * Read the Bridge token from a private file. Refuses symlinks, oversized files
 * and files other local accounts can read. Never logs or returns file content in
 * an error.
 */
export async function readPrivateTokenFile(path: string, options: ReadTokenFileOptions = {}): Promise<string> {
  const platform = options.platform ?? process.platform
  const checkDirectory = options.checkDirectory ?? !isDefaultTokenFile(path)
  let before
  try {
    // bigint: Windows file ids do not fit a double, and the id comparison below must be exact.
    before = await lstat(path, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`companion token file not found: ${path} (create it with the companion:token command)`)
    }
    throw new Error(`companion token file cannot be inspected: ${path}`)
  }
  if (!before.isFile() || before.isSymbolicLink() || before.size <= 0n || before.size > BigInt(MAX_TOKEN_FILE_BYTES)) {
    throw new Error('companion token file must be a small regular file, not a link')
  }
  const directory = dirname(resolve(path))
  if (platform === 'win32' && process.platform === 'win32') {
    await assertWindowsPrivateAcl(path, checkDirectory ? directory : null)
  } else if (process.platform !== 'win32') {
    const uid = BigInt(userInfo().uid)
    if ((before.mode & 0o077n) !== 0n || before.uid !== uid) {
      throw new Error('companion token file must be owned by and readable only by the current user (mode 0600)')
    }
    if (checkDirectory) {
      const parent = await lstat(directory, { bigint: true })
      if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o022n) !== 0n) {
        throw new Error('the directory of the companion token file must be owned by the current user and not writable by others')
      }
    }
  }
  const resolvedBefore = await realpath(path)
  const handle = await open(path, constants.O_RDONLY)
  try {
    const opened = await handle.stat({ bigint: true })
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
        await realpath(path) !== resolvedBefore) {
      throw new Error('companion token file changed while it was being opened')
    }
    const bytes = await handle.readFile()
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_TOKEN_FILE_BYTES) {
      throw new Error('companion token file has an invalid size')
    }
    const token = bytes.toString('utf8').trim()
    assertHighEntropyToken(token, 'companion token file content')
    return token
  } finally {
    await handle.close()
  }
}
