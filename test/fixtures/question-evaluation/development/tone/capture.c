typedef void (*tone_sink)(unsigned);
static tone_sink listener;
static unsigned last_tick;

void tone_subscribe(tone_sink handler)
{
    listener = handler;
}

void tone_irq(unsigned tick)
{
    unsigned width = tick - last_tick;
    last_tick = tick;
    if (listener && width != 0)
        listener(width);
}
