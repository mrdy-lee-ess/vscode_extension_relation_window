extern void piezo_emit(unsigned cycles);
extern unsigned timer_us(void);
static unsigned sent_us;
static int awaiting_echo;

void sonar_ping(void)
{
    sent_us = timer_us();
    piezo_emit(8);
    awaiting_echo = 1;
}

unsigned sonar_echo(void)
{
    unsigned elapsed = timer_us() - sent_us;
    if (!awaiting_echo || elapsed < 150) {
        return 0;
    }
    awaiting_echo = 0;
    return elapsed * 343u / 2000u;
}
