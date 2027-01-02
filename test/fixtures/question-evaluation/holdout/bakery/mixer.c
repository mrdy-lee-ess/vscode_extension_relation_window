extern unsigned batch_weight(void);
extern void paddle_spin(unsigned rpm);
extern int lid_closed(void);
static unsigned knead_seconds;

int mixer_start(void)
{
    if (!lid_closed())
        return -1;
    unsigned load = batch_weight();
    knead_seconds = load / 10 + 30;
    paddle_spin(load > 2000 ? 40 : 80);
    return 0;
}
