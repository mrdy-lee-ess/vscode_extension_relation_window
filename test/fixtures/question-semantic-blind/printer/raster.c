extern void head_shift(unsigned char dots);
extern void head_latch(void);

void print_row(const unsigned char *pixels, unsigned width)
{
    unsigned char dots = 0;
    for (unsigned x = 0; x < width; ++x) {
        if (pixels[x] < 128) {
            dots |= 0x80u >> (x & 7u);
        }
        if ((x & 7u) == 7u || x + 1 == width) {
            head_shift(dots);
            dots = 0;
        }
    }
    head_latch();
}
