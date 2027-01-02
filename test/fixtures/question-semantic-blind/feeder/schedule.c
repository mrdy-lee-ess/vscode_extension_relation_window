extern void dispense_portions(unsigned amount);
static const unsigned meal_minutes[] = { 8 * 60, 18 * 60 };
static unsigned served_mask;

void feeder_minute(unsigned minute_of_day)
{
    if (minute_of_day == 0) served_mask = 0;
    for (unsigned slot = 0; slot < 2; ++slot) {
        unsigned bit = 1u << slot;
        if (minute_of_day != meal_minutes[slot] || (served_mask & bit)) continue;
        served_mask |= bit;
        dispense_portions(slot == 0 ? 2 : 1);
    }
}
