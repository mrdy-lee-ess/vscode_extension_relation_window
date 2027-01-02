extern void vibration_pwm(unsigned level);
static unsigned rumble_ticks;

void gamepad_rumble(unsigned strength, unsigned duration_ms)
{
    if (strength > 100) strength = 100;
    rumble_ticks = (duration_ms + 9) / 10;
    vibration_pwm(rumble_ticks ? strength : 0);
}

void rumble_tick_10ms(void)
{
    if (rumble_ticks && --rumble_ticks == 0) {
        vibration_pwm(0);
    }
}
