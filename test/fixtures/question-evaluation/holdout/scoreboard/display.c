extern unsigned home_score, away_score, extra_time;
extern void panel_send(const unsigned char *data, unsigned length);

void scoreboard_refresh(void)
{
    unsigned char packet[4];
    packet[0] = 0xA5;
    packet[1] = (unsigned char)(home_score << 4 | (away_score & 15));
    packet[2] = extra_time != 0;
    packet[3] = packet[0] ^ packet[1] ^ packet[2];
    panel_send(packet, sizeof packet);
}
