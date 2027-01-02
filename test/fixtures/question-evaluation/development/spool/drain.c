extern unsigned spool[], head, tail;
extern int print_ticket(unsigned id);

void spool_drain(void)
{
    if (head == tail)
        return;
    unsigned id = spool[head];
    int result = print_ticket(id);
    if (result == 0)
        head = (head + 1) & 15;
}
