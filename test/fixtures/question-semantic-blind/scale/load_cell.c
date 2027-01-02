extern int load_cell_counts(void);
static int tare_counts;
int net_grams;

void scale_tare(void)
{
    tare_counts = load_cell_counts();
}

void scale_measure(void)
{
    int relative = load_cell_counts() - tare_counts;
    if (relative < 0) {
        relative = 0;
    }
    net_grams = (relative + 8) / 16;
}
