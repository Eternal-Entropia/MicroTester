#ifndef SIGMA_DELTA_DAC_H
#define SIGMA_DELTA_DAC_H

#include <stdint.h>
#include <stdbool.h>
#include "shared_mem.h"

void sigma_delta_dac_init();
void sigma_delta_dac_prepare(uint8_t pin, uint16_t length, uint8_t prescalerExp);
void sigma_delta_dac_play();
uint16_t sigma_delta_dac_get_buf_len();
uint16_t sigma_delta_dac_get_max_buf_size();
void sigma_delta_dac_write_chunk(uint16_t offset, const uint8_t* data, uint16_t len);
// SDR mixer LO on-device sine disabled; VNA / FR Sine uses prepare_sine_sync.
// void sigma_delta_dac_play_sine(uint8_t pin, uint32_t freqHz, uint16_t maxRingBytes = 0);
void sigma_delta_dac_prepare_sine_sync(uint8_t pin, uint32_t freqHz);
bool sigma_delta_dac_is_sync_ready();
void sigma_delta_dac_trigger_sync();
uint32_t sigma_delta_dac_get_actual_freq();
void sigma_delta_dac_stop();

// Dynamic RAM switching hooks
void sigma_delta_dac_on_osc_start();
void sigma_delta_dac_on_osc_stop();

#endif // SIGMA_DELTA_DAC_H
