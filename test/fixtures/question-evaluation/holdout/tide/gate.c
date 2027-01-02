extern unsigned flood_request;
extern int gate_locked(void);
extern void siren_pulse(unsigned seconds);
extern void sluice_open(void);

int tide_dispatch(void)
{
    if (!flood_request || gate_locked())
        return 0;
    siren_pulse(4);
    sluice_open();
    flood_request = 0;
    return 1;
}
