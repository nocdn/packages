#ifndef RECORD_BRIDGING_H
#define RECORD_BRIDGING_H

#include <stdint.h>

typedef struct record_mp3_encoder record_mp3_encoder;

record_mp3_encoder *record_mp3_open(const char *path, int sample_rate, int channels);
int record_mp3_write(record_mp3_encoder *encoder, const int16_t *samples, int frame_count);
int record_mp3_close(record_mp3_encoder *encoder, int finish);

#endif
