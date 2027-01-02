extern unsigned crane_direction;
extern void hoist_stop(void);
extern unsigned limit_switches(void);
static unsigned crane_blocked;

int crane_interlock(void)
{
    unsigned ends = limit_switches();
    if ((ends & crane_direction) != 0) {
        hoist_stop();
        crane_blocked |= ends;
        return -1;
    }
    return 0;
}
