#include "apps/app_vibe_coding/watch_vibe_home_route.h"

#include <cassert>

int main()
{
    using vibecoding::HomeDestination;
    using vibecoding::HomeShoulder;

    static_assert(vibecoding::homeDestination(HomeShoulder::Left) == HomeDestination::Tasks);
    static_assert(vibecoding::homeDestination(HomeShoulder::Right) == HomeDestination::Recording);

    assert(vibecoding::homeDestination(HomeShoulder::Left) == HomeDestination::Tasks);
    assert(vibecoding::homeDestination(HomeShoulder::Right) == HomeDestination::Recording);
    return 0;
}
