extern int net_grams;
void (*weight_ready)(int grams);
static int anchor_grams;
static unsigned steady_samples;

void scale_check_stability(void)
{
    int drift = net_grams - anchor_grams;
    if (drift < -2 || drift > 2) {
        anchor_grams = net_grams;
        steady_samples = 0;
        return;
    }
    if (steady_samples < 5 && ++steady_samples == 5 && weight_ready) {
        weight_ready(net_grams);
    }
}
