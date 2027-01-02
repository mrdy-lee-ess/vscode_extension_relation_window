extern unsigned step_count;
void (*goal_reached)(void);
static unsigned daily_goal = 8000;
static int notified;

unsigned walking_meters(unsigned stride_cm)
{
    return step_count * stride_cm / 100;
}

void check_walk_goal(void)
{
    if (!notified && step_count >= daily_goal && goal_reached) {
        notified = 1;
        goal_reached();
    }
}

void reset_walk_day(void)
{
    step_count = 0;
    notified = 0;
}
