#define THAW_MINUTES 12
unsigned thaw_remaining;
static unsigned runtime_minutes;

void freezer_minute(int compressor_on)
{
    if (thaw_remaining) {
        --thaw_remaining;
        return;
    }
    if (compressor_on && ++runtime_minutes >= 480) {
        thaw_remaining = THAW_MINUTES;
        runtime_minutes = 0;
    }
}
