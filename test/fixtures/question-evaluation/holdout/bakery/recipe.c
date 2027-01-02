struct recipe { unsigned flour, water, salt; };
static struct recipe batch;

void bakery_mix(unsigned grams)
{
    batch.flour = grams;
    batch.water = grams * 3 / 5;
    batch.salt = (grams + 49) / 50;
}

unsigned batch_weight(void)
{
    return batch.flour + batch.water + batch.salt;
}
