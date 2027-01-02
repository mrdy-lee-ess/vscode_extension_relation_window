extern void raise_warp(void);
extern void insert_weft(void);
extern void lower_warp(void);
typedef void (*stitch)(void);
static stitch stages[] = { raise_warp, insert_weft, lower_warp };
static unsigned phase;

void loom_step(void)
{
    stages[phase]();
    if (++phase == 3)
        phase = 0;
}
