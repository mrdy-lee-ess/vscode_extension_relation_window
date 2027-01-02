static unsigned ranges_mm[4];
static unsigned cursor;
static unsigned count;

unsigned sonar_average(unsigned distance_mm)
{
    if (!distance_mm || distance_mm > 6000) return 0;
    ranges_mm[cursor] = distance_mm;
    cursor = (cursor + 1) % 4;
    if (count < 4) ++count;
    unsigned sum = 0;
    for (unsigned i = 0; i < count; ++i) sum += ranges_mm[i];
    return sum / count;
}
