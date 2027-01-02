extern unsigned scanner_dark, scanner_span;
extern void pixel_emit(unsigned brightness);

void scanner_pixel(unsigned level)
{
    if (!scanner_span)
        return;
    unsigned value = level > scanner_dark ? level - scanner_dark : 0;
    if (value > scanner_span)
        value = scanner_span;
    pixel_emit(value * 255 / scanner_span);
}
