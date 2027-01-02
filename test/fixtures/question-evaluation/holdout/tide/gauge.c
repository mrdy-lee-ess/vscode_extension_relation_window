extern int sonar_depth(void);
static unsigned high_streak;
unsigned flood_request;

void tide_sample(void)
{
    int depth = sonar_depth();
    if (depth < 180) {
        high_streak = 0;
        return;
    }
    if (++high_streak == 3)
        flood_request = 1;
}
