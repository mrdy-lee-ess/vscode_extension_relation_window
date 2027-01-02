extern unsigned adc_read(unsigned channel);
unsigned line_pressure;
unsigned pressure_errors;

void pump_sample(void)
{
    unsigned raw = adc_read(3);
    if (raw > 4095) {
        ++pressure_errors;
        return;
    }
    line_pressure = raw * 5 / 8;
}
