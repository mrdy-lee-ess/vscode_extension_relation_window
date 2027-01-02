unsigned home_score, away_score, extra_time;

void score_goal(unsigned away)
{
    if (away)
        ++away_score;
    else
        ++home_score;
}

void match_end(unsigned finals)
{
    if (finals && home_score == away_score)
        extra_time = 15;
}
