extern int paper_present(void);
extern void feed_step(void);
static unsigned steps_left;
static unsigned paper_faults;

void advance_label(unsigned rows)
{
    steps_left = rows * 3;
}

void feed_tick(void)
{
    if (!steps_left) return;
    if (!paper_present()) {
        ++paper_faults;
        steps_left = 0;
        return;
    }
    feed_step();
    --steps_left;
}
