extern unsigned glass_reflectance(void);
static unsigned dry_reference;
unsigned wipe_interval_ms;

void wiper_calibrate(void)
{
    dry_reference = glass_reflectance();
}

void wiper_sample(void)
{
    unsigned light = glass_reflectance();
    unsigned loss = light < dry_reference ? dry_reference - light : 0;
    if (loss < 12) {
        wipe_interval_ms = 0;
        return;
    }
    wipe_interval_ms = loss > 80 ? 700 : 2400;
}
