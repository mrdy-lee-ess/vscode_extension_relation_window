static int armed;
static unsigned last_step_ms;
unsigned step_count;

void pedometer_sample(int vertical_mg, unsigned now_ms)
{
    if (vertical_mg < 900) {
        armed = 1;
    }
    if (!armed || vertical_mg < 1150) return;
    armed = 0;
    if (now_ms - last_step_ms < 250) return;
    last_step_ms = now_ms;
    ++step_count;
}
