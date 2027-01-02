extern int radio_receive(unsigned char *dst, unsigned size);
unsigned beacon_seq, beacon_age;

void beacon_poll(void)
{
    unsigned char frame[12];
    int count = radio_receive(frame, sizeof frame);
    if (count != 12 || frame[0] != 0x42)
        return;
    beacon_seq = (unsigned)frame[2] << 8 | frame[3];
    beacon_age = 0;
}
