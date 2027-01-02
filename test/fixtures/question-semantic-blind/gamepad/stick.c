extern int axis_adc(unsigned channel);
static int center;
int stick_x;

void calibrate_stick(void)
{
    center = axis_adc(2);
}

int stick_filter(int sample)
{
    int offset = sample - center;
    if (offset > -24 && offset < 24) {
        return 0;
    }
    return offset / 8;
}

void poll_stick(void)
{
    stick_x = stick_filter(axis_adc(2));
}
