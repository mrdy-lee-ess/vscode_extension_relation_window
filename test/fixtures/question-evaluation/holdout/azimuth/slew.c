extern int aim_delta(void);
extern void azimuth_move(int steps);
extern void mount_brake(void);

void telescope_slew(void)
{
    int error = aim_delta();
    if (error >= -1 && error <= 1) {
        mount_brake();
        return;
    }
    int steps = error < 0 ? -8 : 8;
    azimuth_move(steps);
}
