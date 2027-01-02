#define KILN_LIMIT 850
extern int thermocouple_read(void);
int kiln_temperature;
unsigned kiln_trip;

void kiln_update(void)
{
    kiln_temperature = thermocouple_read();
    if (kiln_temperature > KILN_LIMIT)
        kiln_trip = 1;
}
