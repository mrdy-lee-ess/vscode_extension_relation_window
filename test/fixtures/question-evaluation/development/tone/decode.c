extern void tone_subscribe(void (*handler)(unsigned));
static int tone_valid;
static unsigned tone_hz;

static void decode_tone(unsigned width)
{
    if (width < 20 || width > 5000) {
        tone_valid = 0;
        return;
    }
    tone_hz = 1000000 / width;
    tone_valid = 1;
}

void tone_init(void)
{
    tone_subscribe(decode_tone);
}
