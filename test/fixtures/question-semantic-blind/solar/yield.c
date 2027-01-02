extern void save_daily_yield(unsigned watt_hours);
static unsigned watt_seconds;
static unsigned peak_watts;

void solar_second(unsigned watts)
{
    watt_seconds += watts;
    if (watts > peak_watts) {
        peak_watts = watts;
    }
}

void solar_end_day(void)
{
    save_daily_yield(watt_seconds / 3600);
    watt_seconds = 0;
    peak_watts = 0;
}
