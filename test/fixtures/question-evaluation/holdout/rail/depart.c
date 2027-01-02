extern unsigned occupied_tracks;
extern void signal_green(unsigned platform);

int rail_depart(unsigned platform, unsigned clear)
{
    if (platform >= 16 || !clear)
        return 0;
    unsigned mask = 1u << platform;
    if (!(occupied_tracks & mask))
        return 0;
    signal_green(platform);
    occupied_tracks &= ~mask;
    return 1;
}
