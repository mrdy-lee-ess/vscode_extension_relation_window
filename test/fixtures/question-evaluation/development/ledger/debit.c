extern unsigned ledger_total;
extern int flash_write(unsigned page, unsigned amount);

int ledger_debit(unsigned fee)
{
    if (fee > ledger_total)
        return -1;
    unsigned next = ledger_total - fee;
    if (flash_write(7, next) != 0)
        return -3;
    ledger_total = next;
    return 0;
}
