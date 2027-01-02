extern int kiln_temperature;
extern unsigned kiln_trip;
extern void heater_disable(void);
extern void warning_lamp(int on);

int kiln_ack(void)
{
    if (kiln_temperature > 600)
        return -2;
    kiln_trip = 0;
    warning_lamp(0);
    return 0;
}

void kiln_guard(void)
{
    if (kiln_trip) {
        heater_disable();
        warning_lamp(1);
    }
}
