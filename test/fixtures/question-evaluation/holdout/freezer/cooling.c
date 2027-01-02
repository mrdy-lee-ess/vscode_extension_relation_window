extern unsigned thaw_remaining;
extern void compressor_set(int enabled);
extern void thaw_coil(int on);
extern int freezer_demand(void);

void freezer_control(void)
{
    if (thaw_remaining != 0) {
        compressor_set(0);
        thaw_coil(1);
        return;
    }
    thaw_coil(0);
    compressor_set(freezer_demand());
}
