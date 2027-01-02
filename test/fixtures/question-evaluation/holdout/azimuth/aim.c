int telescope_goal;
extern int encoder_degrees(void);

int aim_delta(void)
{
    int actual = encoder_degrees();
    int diff = telescope_goal - actual;
    if (diff > 180)
        diff -= 360;
    if (diff < -180)
        diff += 360;
    return diff;
}
