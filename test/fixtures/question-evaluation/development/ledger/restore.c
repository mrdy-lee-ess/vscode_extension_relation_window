extern int flash_read(unsigned page, unsigned *dst);
unsigned ledger_total;

int ledger_restore(void)
{
    unsigned saved;
    int status = flash_read(7, &saved);
    if (status || saved > 99999) {
        ledger_total = 0;
        return 0;
    }
    ledger_total = saved;
    return 1;
}
