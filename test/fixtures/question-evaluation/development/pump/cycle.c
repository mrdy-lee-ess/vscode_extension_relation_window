extern unsigned line_pressure;
extern void drive_pump(int on);
static int pumping;

void pump_cycle(int inhibit)
{
    if (inhibit || line_pressure >= 900) {
        pumping = 0;
        drive_pump(0);
    } else if (!pumping && line_pressure < 520) {
        pumping = 1;
        drive_pump(1);
    }
}
