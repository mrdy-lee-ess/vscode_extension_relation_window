extern unsigned read_light(void);
unsigned scanner_dark, scanner_span;

int scanner_calibrate(unsigned white)
{
    scanner_dark = read_light();
    if (white <= scanner_dark)
        return -4;
    scanner_span = white - scanner_dark;
    return 0;
}
