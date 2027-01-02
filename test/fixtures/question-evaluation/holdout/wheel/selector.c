extern int wheel_position;
extern void selection_changed(unsigned item);
static unsigned selected;

void wheel_poll(void)
{
    int steps = wheel_position / 4;
    unsigned next = (unsigned)steps & 7u;
    if (selected != next) {
        selected = next;
        selection_changed(selected);
    }
}
