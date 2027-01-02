extern unsigned wipe_interval_ms;
extern int blade_at_rest(void);
extern void wiper_motor(int on);
static int moving;
static int left_park;
static unsigned last_park_ms;

void wiper_tick(unsigned now_ms)
{
    if (moving) {
        if (!blade_at_rest()) {
            left_park = 1;
        } else if (left_park) {
            wiper_motor(0);
            moving = 0;
            last_park_ms = now_ms;
        }
        return;
    }
    if (wipe_interval_ms && now_ms - last_park_ms >= wipe_interval_ms) {
        left_park = 0;
        moving = 1;
        wiper_motor(1);
    }
}
