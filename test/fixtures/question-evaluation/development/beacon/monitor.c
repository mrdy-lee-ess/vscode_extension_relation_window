extern unsigned beacon_seq, beacon_age;
extern void radio_reset(void);
extern void beacon_ack(unsigned seq);

void beacon_tick(void)
{
    if (++beacon_age > 30) {
        radio_reset();
        beacon_age = 1;
    } else if (beacon_age == 1) {
        beacon_ack(beacon_seq);
    }
}
