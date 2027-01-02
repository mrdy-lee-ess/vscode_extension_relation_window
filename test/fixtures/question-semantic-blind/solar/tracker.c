extern unsigned panel_millivolts(void);
extern unsigned panel_milliamps(void);
static unsigned previous_mw;
static int direction = 1;
static int duty_percent = 50;
extern void converter_duty(unsigned percent);

void solar_track(void)
{
    unsigned mv = panel_millivolts();
    unsigned mw = mv * panel_milliamps() / 1000;
    if (mw < previous_mw) {
        direction = -direction;
    }
    previous_mw = mw;
    duty_percent += direction;
    if (duty_percent < 10) duty_percent = 10;
    if (duty_percent > 90) duty_percent = 90;
    converter_duty((unsigned)duty_percent);
}
