extern void drum_enable(int on);
extern void feeder_jam_alarm(void);
static unsigned pulses_left;
static unsigned stalled_ticks;

void dispense_portions(unsigned amount)
{
    pulses_left = amount * 6;
    stalled_ticks = 0;
    drum_enable(pulses_left != 0);
}

void feeder_tick(int pulse)
{
    if (!pulses_left) return;
    if (pulse) {
        stalled_ticks = 0;
        --pulses_left;
    } else if (++stalled_ticks >= 40) {
        feeder_jam_alarm();
        pulses_left = 0;
    }
    if (!pulses_left) drum_enable(0);
}
