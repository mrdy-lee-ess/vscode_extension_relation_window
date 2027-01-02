unsigned occupied_tracks;

int rail_reserve(unsigned track)
{
    if (track >= 16)
        return -1;
    unsigned bit = 1u << track;
    if (occupied_tracks & bit)
        return -2;
    occupied_tracks |= bit;
    return 0;
}
