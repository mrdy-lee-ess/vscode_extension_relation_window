extern void loom_step(void);
extern int thread_intact(void);
extern void clutch_release(void);
unsigned broken_threads;

void loom_edge(unsigned rising)
{
    if (!rising)
        return;
    if (!thread_intact()) {
        clutch_release();
        ++broken_threads;
        return;
    }
    loom_step();
}
