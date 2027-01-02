extern void hoist_up(void);
extern void hoist_down(void);
extern void hoist_stop(void);
unsigned crane_direction;

void crane_command(unsigned opcode)
{
    switch (opcode) {
    case 7:
        crane_direction = 1;
        hoist_up();
        break;
    case 9:
        crane_direction = 2;
        hoist_down();
        break;
    default:
        crane_direction = 0;
        hoist_stop();
    }
}
