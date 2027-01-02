static unsigned previous;
int wheel_position;

void wheel_irq(unsigned pins)
{
    static const int delta[4] = { 0, 1, -1, 0 };
    unsigned index = ((previous & 1) << 1) | ((pins >> 1) & 1);
    wheel_position += delta[index];
    previous = pins;
}
