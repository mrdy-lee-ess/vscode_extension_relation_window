unsigned spool[16];
unsigned head, tail, lost;

int spool_offer(unsigned ticket)
{
    unsigned next = (tail + 1) & 15;
    if (next == head) {
        ++lost;
        return -1;
    }
    spool[tail] = ticket;
    tail = next;
    return 0;
}
