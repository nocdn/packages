#include "record-bridging.h"

#include "layer3.h"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

struct record_mp3_encoder {
    shine_t shine;
    FILE *file;
    int channels;
    int frame_size;
    int buffered_frames;
    int16_t pcm[SHINE_MAX_SAMPLES * 2];
};

record_mp3_encoder *record_mp3_open(const char *path, int sample_rate, int channels) {
    record_mp3_encoder *encoder = calloc(1, sizeof(*encoder));
    if (encoder == NULL) {
        return NULL;
    }

    shine_config_t config = {0};
    config.wave.channels = channels == 2 ? PCM_STEREO : PCM_MONO;
    config.wave.samplerate = sample_rate;
    shine_set_config_mpeg_defaults(&config.mpeg);
    config.mpeg.mode = channels == 2 ? JOINT_STEREO : MONO;
    config.mpeg.bitr = channels == 2 ? 192 : 128;
    encoder->shine = shine_initialise(&config);
    if (encoder->shine == NULL) {
        free(encoder);
        return NULL;
    }
    encoder->channels = channels;
    encoder->frame_size = shine_samples_per_pass(encoder->shine);

    int fd = open(path, O_WRONLY | O_CREAT | O_EXCL, 0666);
    if (fd >= 0) {
        encoder->file = fdopen(fd, "wb");
    }
    if (encoder->file == NULL) {
        int saved_errno = errno;
        if (fd >= 0) {
            close(fd);
            unlink(path);
        }
        shine_close(encoder->shine);
        free(encoder);
        errno = saved_errno;
        return NULL;
    }
    return encoder;
}

static int encode_frame(record_mp3_encoder *encoder) {
    int length;
    unsigned char *bytes = shine_encode_buffer_interleaved(encoder->shine, encoder->pcm, &length);
    encoder->buffered_frames = 0;
    return fwrite(bytes, 1, (size_t)length, encoder->file) == (size_t)length ? 0 : -1;
}

int record_mp3_write(record_mp3_encoder *encoder, const int16_t *samples, int frame_count) {
    while (frame_count > 0) {
        int available = encoder->frame_size - encoder->buffered_frames;
        int frames = frame_count < available ? frame_count : available;
        size_t sample_count = (size_t)frames * (size_t)encoder->channels;
        memcpy(encoder->pcm + encoder->buffered_frames * encoder->channels,
               samples, sample_count * sizeof(*samples));
        samples += sample_count;
        frame_count -= frames;
        encoder->buffered_frames += frames;
        if (encoder->buffered_frames == encoder->frame_size && encode_frame(encoder) != 0) {
            return -1;
        }
    }
    return 0;
}

int record_mp3_close(record_mp3_encoder *encoder, int finish) {
    int result = 0;
    if (finish && encoder->buffered_frames > 0) {
        int first = encoder->buffered_frames * encoder->channels;
        int end = encoder->frame_size * encoder->channels;
        memset(encoder->pcm + first, 0, (size_t)(end - first) * sizeof(*encoder->pcm));
        result = encode_frame(encoder);
    }
    if (finish && result == 0) {
        int length;
        unsigned char *bytes = shine_flush(encoder->shine, &length);
        if (fwrite(bytes, 1, (size_t)length, encoder->file) != (size_t)length) {
            result = -1;
        }
    }
    if (fclose(encoder->file) != 0) {
        result = -1;
    }
    shine_close(encoder->shine);
    free(encoder);
    return result;
}
