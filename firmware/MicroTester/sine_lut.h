#ifndef SINE_LUT_H
#define SINE_LUT_H

#include <stdint.h>

// ================ Shared sine table (single source of truth) =================
// Quarter-wave table only: every 16th entry of the 32768-point Q15 sine
// covering 0..pi/2 inclusive (513 stored values + peak duplicate guard).
// sine_lut_at() linearly interpolates between stored entries, so the
// logical 32768-point grid is unchanged; error vs the full table is
// <= 1 Q15 LSB (the table quantization floor itself is ~0.5 LSB).
// The rest of the circle is reconstructed from symmetry in sine_lut_at():
//   sin(pi - x) =  sin(x)   (quadrants 1 and 3 mirror around pi/2)
//   sin(x + pi) = -sin(x)   (lower half is the negated upper half)
// Logical grid is 32768 points per period: table quantization floor is
// around -90 dBc (Q15 amplitude rounding becomes comparable), 8x finer
// than the 4096-point table and 128x finer than the old 256-point one.
//
// Phase index: top log2(SINE_LUT_N) bits of a 32-bit phase accumulator ->
// SINE_LUT_SHIFT. Quarter turn (cosine) = SINE_LUT_QUARTER entries.
//
// Consumers:
//  - sigma_delta_dac : tone input for the sigma-delta modulator (Q15 -> float):
//                      order 1 for the SDR mixer LO, order 2 for FR Sine
//  - modulator       : AM/FM/SSB carrier and internal tone (native Q15)
//  - sdr_rx          : demod NCO cosine table is DERIVED from it (cos = sine
//                      advanced by 90 deg).
//
// Cosine at phase index idx:  sine_lut_at(idx + SINE_LUT_QUARTER)

#define SINE_LUT_N          32768u
#define SINE_LUT_MASK       (SINE_LUT_N - 1u)
#define SINE_LUT_HALF_N     (SINE_LUT_N / 2u)
#define SINE_LUT_SHIFT      17u   // 32 - log2(SINE_LUT_N)
#define SINE_LUT_QUARTER    (SINE_LUT_N / 4u)   // 90 deg phase step
#define SINE_LUT_QTR_MASK   (SINE_LUT_QUARTER - 1u)
#define SINE_LUT_STEP       16u   // stored every 16th grid point; sine_lut_at() interpolates
#define SINE_LUT_STORED_N   ((SINE_LUT_QUARTER / SINE_LUT_STEP) + 2u) // incl. peak + duplicate guard entry

// Quarter-wave (0..pi/2) table in FLASH.
extern const int16_t SINQTR[SINE_LUT_STORED_N] __attribute__((weak)) = {
        0, 101, 201, 302, 402, 503, 603, 704, 804, 905, 1005, 1106, 1206, 1307, 1407, 1507,
        1608, 1708, 1809, 1909, 2009, 2110, 2210, 2310, 2410, 2511, 2611, 2711, 2811, 2911, 3012, 3112,
        3212, 3312, 3412, 3512, 3612, 3712, 3811, 3911, 4011, 4111, 4210, 4310, 4410, 4509, 4609, 4708,
        4808, 4907, 5007, 5106, 5205, 5305, 5404, 5503, 5602, 5701, 5800, 5899, 5998, 6096, 6195, 6294,
        6393, 6491, 6590, 6688, 6786, 6885, 6983, 7081, 7179, 7277, 7375, 7473, 7571, 7669, 7767, 7864,
        7962, 8059, 8157, 8254, 8351, 8448, 8545, 8642, 8739, 8836, 8933, 9030, 9126, 9223, 9319, 9416,
        9512, 9608, 9704, 9800, 9896, 9992, 10087, 10183, 10278, 10374, 10469, 10564, 10659, 10754, 10849, 10944,
        11039, 11133, 11228, 11322, 11417, 11511, 11605, 11699, 11793, 11886, 11980, 12074, 12167, 12260, 12353, 12446,
        12539, 12632, 12725, 12817, 12910, 13002, 13094, 13187, 13279, 13370, 13462, 13554, 13645, 13736, 13828, 13919,
        14010, 14101, 14191, 14282, 14372, 14462, 14553, 14643, 14732, 14822, 14912, 15001, 15090, 15180, 15269, 15358,
        15446, 15535, 15623, 15712, 15800, 15888, 15976, 16063, 16151, 16238, 16325, 16413, 16499, 16586, 16673, 16759,
        16846, 16932, 17018, 17104, 17189, 17275, 17360, 17445, 17530, 17615, 17700, 17784, 17869, 17953, 18037, 18121,
        18204, 18288, 18371, 18454, 18537, 18620, 18703, 18785, 18868, 18950, 19032, 19113, 19195, 19276, 19357, 19438,
        19519, 19600, 19680, 19761, 19841, 19921, 20000, 20080, 20159, 20238, 20317, 20396, 20475, 20553, 20631, 20709,
        20787, 20865, 20942, 21019, 21096, 21173, 21250, 21326, 21403, 21479, 21554, 21630, 21705, 21781, 21856, 21930,
        22005, 22079, 22154, 22227, 22301, 22375, 22448, 22521, 22594, 22667, 22739, 22812, 22884, 22956, 23027, 23099,
        23170, 23241, 23311, 23382, 23452, 23522, 23592, 23662, 23731, 23801, 23870, 23938, 24007, 24075, 24143, 24211,
        24279, 24346, 24413, 24480, 24547, 24613, 24680, 24746, 24811, 24877, 24942, 25007, 25072, 25137, 25201, 25265,
        25329, 25393, 25456, 25519, 25582, 25645, 25708, 25770, 25832, 25893, 25955, 26016, 26077, 26138, 26198, 26259,
        26319, 26378, 26438, 26497, 26556, 26615, 26674, 26732, 26790, 26848, 26905, 26962, 27019, 27076, 27133, 27189,
        27245, 27300, 27356, 27411, 27466, 27521, 27575, 27629, 27683, 27737, 27790, 27843, 27896, 27949, 28001, 28053,
        28105, 28157, 28208, 28259, 28310, 28360, 28411, 28460, 28510, 28560, 28609, 28658, 28706, 28755, 28803, 28850,
        28898, 28945, 28992, 29039, 29085, 29131, 29177, 29223, 29268, 29313, 29358, 29403, 29447, 29491, 29534, 29578,
        29621, 29664, 29706, 29749, 29791, 29832, 29874, 29915, 29956, 29997, 30037, 30077, 30117, 30156, 30195, 30234,
        30273, 30311, 30349, 30387, 30424, 30462, 30498, 30535, 30571, 30607, 30643, 30679, 30714, 30749, 30783, 30818,
        30852, 30885, 30919, 30952, 30985, 31017, 31050, 31082, 31113, 31145, 31176, 31206, 31237, 31267, 31297, 31327,
        31356, 31385, 31414, 31442, 31470, 31498, 31526, 31553, 31580, 31607, 31633, 31659, 31685, 31710, 31736, 31760,
        31785, 31809, 31833, 31857, 31880, 31903, 31926, 31949, 31971, 31993, 32014, 32036, 32057, 32077, 32098, 32118,
        32137, 32157, 32176, 32195, 32213, 32232, 32250, 32267, 32285, 32302, 32318, 32335, 32351, 32367, 32382, 32397,
        32412, 32427, 32441, 32455, 32469, 32482, 32495, 32508, 32521, 32533, 32545, 32556, 32567, 32578, 32589, 32599,
        32609, 32619, 32628, 32637, 32646, 32655, 32663, 32671, 32678, 32685, 32692, 32699, 32705, 32711, 32717, 32722,
        32728, 32732, 32737, 32741, 32745, 32748, 32752, 32755, 32757, 32759, 32761, 32763, 32765, 32766, 32766, 32767,
        32767, 32767,
};

// Full-circle sine at a 32-bit phase-accumulator index (Q15, +-32767).
// Quadrants are folded onto the stored quarter: mirror in quadrants 1 and 3,
// negate in quadrants 2 and 3. The peak at pi/2 is the stored entry [8192].
static inline int32_t sine_lut_at(uint32_t idx) {
    idx &= SINE_LUT_MASK;
    uint32_t off = idx & SINE_LUT_QTR_MASK;
    if (idx & SINE_LUT_QUARTER) off = SINE_LUT_QUARTER - off;
    // Stored step is SINE_LUT_STEP grid points; interpolate (rounded).
    // off == SINE_LUT_QUARTER (peak) reads the duplicate guard entry.
    const uint32_t b = off / SINE_LUT_STEP;
    const int32_t v0 = SINQTR[b];
    const int32_t v1 = SINQTR[b + 1];
    const int32_t v = v0 + (((v1 - v0) * (int32_t)(off - b * SINE_LUT_STEP) + (int32_t)(SINE_LUT_STEP / 2)) / (int32_t)SINE_LUT_STEP);
    return (idx & SINE_LUT_HALF_N) ? -v : v;
}

// Float radians -> Q15 sine/cosine with linear interpolation between adjacent
// grid points. Lets FR and SDR do trig without pulling libm sinf/cosf (and
// their rem_pio2/kernel_sin/cos chain); error is ~1 Q15 LSB.
static inline int32_t sine_lut_rad_q15(float rad, uint32_t quarterOff) {
    const float INV_TWO_PI = 0.15915494309189535f;
    float turns = rad * INV_TWO_PI;
    int32_t whole = (int32_t)turns;
    turns -= (float)whole;
    if (turns < 0.0f) turns += 1.0f;
    const float g = turns * (float)SINE_LUT_N;
    const uint32_t i0 = (uint32_t)g;
    const uint32_t idx0 = (i0 + quarterOff) & SINE_LUT_MASK;
    const int32_t v0 = sine_lut_at(idx0);
    const uint32_t frac = (uint32_t)((g - (float)i0) * 256.0f + 0.5f);
    if (frac == 0) return v0;
    const int32_t v1 = sine_lut_at((idx0 + 1u) & SINE_LUT_MASK);
    return v0 + (((v1 - v0) * (int32_t)frac + 128) >> 8);
}
static inline float sine_lut_sin(float rad) {
    return (float)sine_lut_rad_q15(rad, 0u) * (1.0f / 32768.0f);
}
static inline float sine_lut_cos(float rad) {
    return (float)sine_lut_rad_q15(rad, SINE_LUT_QUARTER) * (1.0f / 32768.0f);
}

#endif // SINE_LUT_H
