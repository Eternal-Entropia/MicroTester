// WebUSB Protocol Handler for MicroTester

const MICROTESTER_VID = 0xCAFE; // Default TinyUSB VID

// Protocol constants (mirror protocol.h)
// MCU clocks -- mirror protocol.h MT_*_HZ defaults (stock 84 MHz).
// Mutable: refreshed from PKT_OC_STATE so every tool computes timer/ADC
// limits from the board's actual clock (stock 84 MHz or OC 96 MHz).
let MT_SYSCLK_HZ = 84000000;
let MT_PCLK1_HZ = 42000000;
let MT_PCLK2_HZ = 84000000;
let MT_TIM2CLK_HZ = 84000000;
let MT_ADC_CLK_HZ = 42000000;
let MT_ADC_MAX_12B_HZ = 2800000;
let MT_ADC_MAX_8B_HZ = 3818000;
let MT_FR_DIRECT_LIMIT_HZ = 1400000; // runtime FR ceiling: 1.4 MHz stock, 1.6 MHz @96 MHz, 2.0 MHz @120 MHz

// Update the clock mirrors from the board's real clock. APB1=/2, APB2=/1 and
// TIM2CLK=PCLK1*2=SYSCLK hold in both stock and OC configs.
function mtSetSystemClockHz(hz) {
    if (!(hz >= 8000000 && hz <= 200000000)) hz = 84000000;
    MT_SYSCLK_HZ = hz;
    MT_PCLK1_HZ = Math.round(hz / 2);
    MT_PCLK2_HZ = hz;
    MT_TIM2CLK_HZ = hz;
    MT_ADC_CLK_HZ = Math.round(hz / 2);
    MT_ADC_MAX_12B_HZ = Math.floor(MT_ADC_CLK_HZ / 15);
    MT_ADC_MAX_8B_HZ = Math.floor(MT_ADC_CLK_HZ / 11);
    MT_FR_DIRECT_LIMIT_HZ = (hz >= 115000000) ? 2000000 : ((hz >= 90000000) ? 1600000 : 1400000); // 1.4 MHz stock / 1.6 MHz @96 / 2.0 MHz @120
    if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('mt-clock-changed', { detail: { hz } }));
    }
}

const CMD_VOLT_START    = 0x10;
const CMD_VOLT_STOP     = 0x11;
const CMD_VOLT_SET_BIAS = 0x14;
const CMD_GET_VREF      = 0x20;
const CMD_OSC_START     = 0x12;
const CMD_OSC_STOP    = 0x13;
const CMD_SIG_START   = 0x30;
const CMD_SIG_STOP    = 0x31;
const CMD_SIGMA_DELTA_START = 0x32;
const CMD_SIGMA_DELTA_STOP  = 0x33;
const CMD_SIGMA_DELTA_DATA  = 0x34;
const CMD_SIGMA_DELTA_SINE  = 0x36; // [pin][freqHz_b0..3] exact sine on the Σ-Δ DAC lane (PB5)
const CMD_LOGIC_START = 0x40;
const CMD_LOGIC_STOP  = 0x41;
const CMD_COMP_TEST  = 0x50;
const CMD_COMP_STOP  = 0x51;
const CMD_COMP_SET_CAL = 0x52; // [vdda_mV(2)][RL0..2(6)][RH0..2(12)][esrZero_x100(2)]
const CMD_COMP_LC_SCAN = 0x53; // LC pair scan by DC resistance; reply = PKT_COMP_LC_PAIR
const CMD_FR_START   = 0x60;
const CMD_FR_STEP    = 0x61;
const CMD_FR_STOP    = 0x62;
const CMD_SDR_START  = 0x70; // [fsKHz_lo][fsKHz_hi][wfFps][pinIdx][adcBits][mode?]
const CMD_SDR_STOP   = 0x71;
const CMD_SDR_TUNE   = 0x72; // [freqListen_b0..3][if0Hz_lo][if0Hz_hi]
const CMD_SDR_SNAP   = 0x73; // no payload: reply = one PKT_SDR_DDC snapshot (complex mode)

const CMD_MOD_START  = 0x80; // Modulator: live AM/FM/SSB/Class-D
const CMD_MOD_STOP   = 0x81;
const CMD_MOD_CONFIG = 0x82; // 32-byte ModConfig (see web/js/modulator.js)
const CMD_MOD_AUDIO_DATA = 0x83; // int8 PCM @ 32 kHz -> MOD_SRC_USB ring

const CMD_OC_SET       = 0x90; // [enable(1)] set 96 MHz boot flag, then reset
const CMD_OC_GET       = 0x91; // no payload: reply PKT_OC_STATE

const PKT_VOLTMETER_DATA     = 0x10;
const PKT_OSCILLOSCOPE_DATA  = 0x12;
const PKT_SIGMA_DELTA_READY  = 0x35;
const PKT_SIGMA_DELTA_FREQ   = 0x36; // [freq_b0..3] really programmed (reply to CMD_SIGMA_DELTA_SINE)
const PKT_VREF_DATA          = 0x20;
const PKT_LOGIC_DATA         = 0x40;
const PKT_COMP_RESULT        = 0x50;
const PKT_COMP_ESR_TABLE     = 0x51;
const PKT_COMP_LC_PAIR       = 0x52; // [found][drive][sense][rdc_x100(4)][r01_x100(4)][r02_x100(4)][r12_x100(4)]
const PKT_FR_DATA            = 0x60;
const PKT_SDR_WF             = 0x70; // [seq][meta][512 log-mag bins], meta bit0 = zone parity
const PKT_SDR_AUDIO          = 0x71; // [seq][meta][int8 samples @ fs/32]
const PKT_SDR_DDC            = 0x73; // [seq][meta][DDC snapshot]; meta: bit0 parity, bit1 = 16-bit,
                                     // bit2 = complex I/Q, bits3-4 = CIC R code (R = 32 >> code)
const PKT_OC_STATE           = 0x90; // [mode(1): 0=stock 84, 1=OC 96][sysclkHz LE(4)]

class MicroTesterUSB {
    constructor() {
        this.device = null;
        this.endpointIn = null;
        this.endpointOut = null;
        this.interfaceNumber = -1;
        this.onConnect = null;
        this.onDisconnect = null;
        this.isReading = false;
        
        // Multi-listener data routing
        this._dataListeners = [];
        // Modules register here so a real USB unplug can stop their running
        // modes and clear the green "active" indicator dots.
        this._disconnectListeners = [];

        // Legacy single callback support (multimeter.js sets this)
        this.onData = null;

        // Listen for device disconnects
        if (navigator.usb) {
            navigator.usb.addEventListener('disconnect', event => {
                if (this.device === event.device) {
                    this.disconnect();
                }
            });
        }
    }

    /** Register a data listener. Returns an id for removal. */
    addDataListener(callback) {
        this._dataListeners.push(callback);
        return callback;
    }

    /** Remove a previously registered data listener. */
    removeDataListener(callback) {
        this._dataListeners = this._dataListeners.filter(cb => cb !== callback);
    }

    /**
     * Register a callback fired when the connected device is unplugged
     * (navigator.usb 'disconnect' event). Unlike the legacy onDisconnect
     * property, listeners are not overwritten by other handlers.
     * Returns the callback for removal via removeDisconnectListener().
     */
    addDisconnectListener(callback) {
        this._disconnectListeners.push(callback);
        return callback;
    }

    removeDisconnectListener(callback) {
        this._disconnectListeners = this._disconnectListeners.filter(cb => cb !== callback);
    }

    /** Internal: notify all disconnect listeners (USB unplug). */
    _dispatchDisconnect() {
        if (this.onDisconnect) {
            try { this.onDisconnect(); } catch (e) { console.error('[USB] onDisconnect handler failed', e); }
        }
        for (const cb of this._disconnectListeners) {
            try { cb(); } catch (e) { console.error('[USB] disconnect handler failed', e); }
        }
    }

    /** Internal: dispatch data to all listeners */
    _dispatchData(data) {
        if (this.onData) this.onData(data);
        for (const cb of this._dataListeners) {
            cb(data);
        }
    }

    async connect() {
        try {
            if (!navigator.usb) {
                alert("WebUSB is not supported in this browser. Please use Google Chrome, MS Edge, or Opera over HTTPS / localhost.");
                return false;
            }

            this.device = await navigator.usb.requestDevice({
                filters: [{ vendorId: MICROTESTER_VID }]
            });
            
            await this.device.open();
            
            // Auto-select configuration and interface
            if (this.device.configuration === null) {
                await this.device.selectConfiguration(1);
            }
            
            // Find Vendor Interface
            let interfaceNumber = -1;
            for (let iface of this.device.configuration.interfaces) {
                for (let alt of iface.alternates) {
                    if (alt.interfaceClass === 0xFF) { // Vendor specific class
                        interfaceNumber = iface.interfaceNumber;
                        break;
                    }
                }
            }

            if (interfaceNumber === -1) {
                throw new Error("No Vendor Specific interface found. Is TinyUSB WebUSB configured?");
            }

            await this.device.claimInterface(interfaceNumber);
            
            this.endpointIn = null;
            this.endpointOut = null;
            
            const alt = this.device.configuration.interfaces[interfaceNumber].alternate;
            for (let ep of alt.endpoints) {
                if (ep.direction === 'in') this.endpointIn = ep.endpointNumber;
                if (ep.direction === 'out') this.endpointOut = ep.endpointNumber;
            }

            this.interfaceNumber = interfaceNumber;

            // WebUSB control transfer to enable WebUSB CDC/Vendor
            await this.device.controlTransferOut({
                requestType: 'class',
                recipient: 'interface',
                request: 0x22, // Set Control Line State
                value: 0x01,   // DTR = 1
                index: interfaceNumber
            });

            console.log("MicroTester connected.");
            if (this.onConnect) this.onConnect();
            
            this.startReading();
            return true;
        } catch (error) {
            console.error("Connection failed: ", error);
            return false;
        }
    }

    async disconnect() {
        if (this.device) {
            this.isReading = false;
            try {
                if (this.interfaceNumber !== -1) {
                    await this.device.controlTransferOut({
                        requestType: 'class',
                        recipient: 'interface',
                        request: 0x22, // Set Control Line State
                        value: 0x00,   // DTR = 0, RTS = 0 (Disconnected)
                        index: this.interfaceNumber
                    });
                }
            } catch (e) {}
            try { await this.device.close(); } catch(e){}
            this.device = null;
            this.interfaceNumber = -1;
            console.log("MicroTester disconnected.");
            this._dispatchDisconnect();
        }
    }

    async sendCommand(cmd, payload = new Uint8Array(0)) {
        if (!this.device || !this.endpointOut) return;
        
        // Protocol: [CMD (1)] [Length (1)] [Payload (N)]
        const buffer = new Uint8Array(2 + payload.length);
        buffer[0] = cmd;
        buffer[1] = payload.length;
        buffer.set(payload, 2);
        
        try {
            await this.device.transferOut(this.endpointOut, buffer);
        } catch (error) {
            console.error("Transfer out error: ", error);
        }
    }

    async startReading() {
        this.isReading = true;
        while (this.isReading && this.device) {
            try {
                const result = await this.device.transferIn(this.endpointIn, 8192);
                if (result.status === 'ok' && result.data.byteLength > 0) {
                    // Slice by the RECEIVED length: transferIn() pre-allocates
                    // the full requested buffer, so the raw .buffer view is
                    // 8192 bytes padded with zeros.
                    this._dispatchData(new Uint8Array(result.data.buffer, result.data.byteOffset, result.data.byteLength));
                }
            } catch (error) {
                if(this.isReading) {
                    console.error("Transfer in error: ", error);
                    this.disconnect();
                }
            }
        }
    }
}

// Global instance
const microTester = new MicroTesterUSB();

// UI bindings for connect
document.addEventListener('DOMContentLoaded', () => {
    const btnConnect = document.getElementById('btnConnect');
    const statusText = document.getElementById('connText');
    const statusDot = document.getElementById('connDot');
    const cfgOc96 = document.getElementById('cfgOc96');
    const cfgOcAuto = document.getElementById('cfgOcAuto');
    const ocAutoField = document.getElementById('ocAutoField');
    const cfgOcLevel = document.getElementById('cfgOcLevel');
    const lblOcStatus = document.getElementById('lblOcStatus');
    let ocQueryTimer = null;

    if (cfgOc96) cfgOc96.disabled = true; // enabled once the board answers CMD_OC_GET
    if (cfgOcAuto) cfgOcAuto.disabled = true;
    if (ocAutoField) ocAutoField.style.display = 'none';
    if (cfgOcLevel) cfgOcLevel.disabled = true;
    if (lblOcStatus) lblOcStatus.textContent = 'Not connected';

    microTester.addDataListener((data) => {
        if (!data || data.length < 8) return;
        if (data[0] !== PKT_OC_STATE || data[1] !== 5 || data[2] !== 0) return;
        const mode = data[3];
        const hz = (data[4] | (data[5] << 8) | (data[6] << 16) | (data[7] << 24)) >>> 0;
        if (ocQueryTimer) { clearTimeout(ocQueryTimer); ocQueryTimer = null; }
        mtSetSystemClockHz(hz);
        // mode bits: bit0 = OC toggle this session, bit1 = auto-start
        // at power-on, bit2 = 120 MHz level (armed or running);
        // hz = running clock.
        const autoOn = !!(mode & 2);
        const lvl120 = !!(mode & 4);
        const nextMh = lvl120 ? 120 : 96;
        const runningOC = hz >= 90000000;
        if (cfgOc96) {
            cfgOc96.checked = !!(mode & 1);
            cfgOc96.disabled = false;
        }
        if (ocAutoField) ocAutoField.style.display = runningOC ? '' : 'none';
        if (cfgOcAuto) {
            cfgOcAuto.checked = autoOn;
            cfgOcAuto.disabled = !runningOC;
        }
        if (cfgOcLevel) {
            cfgOcLevel.value = lvl120 ? '1' : '0';
            cfgOcLevel.disabled = false;
        }
        if (lblOcStatus) {
            const mh = Math.round(hz / 1000000);
            lblOcStatus.textContent = runningOC
                ? (autoOn ? `Running at ${mh} MHz (overclock) — auto-start: next power-on ${nextMh} MHz`
                          : `Running at ${mh} MHz (overclock) — next power-on: 84 MHz stock`)
                : (autoOn ? `Running at ${mh} MHz (stock) — auto-start: next power-on ${nextMh} MHz`
                          : `Running at ${mh} MHz (stock)`);
        }
    });

    if (cfgOc96) {
        cfgOc96.addEventListener('change', async () => {
            if (!microTester.device) {
                cfgOc96.checked = !cfgOc96.checked;
                if (lblOcStatus) lblOcStatus.textContent = 'Connect USB first';
                return;
            }
            const want = cfgOc96.checked;
            if (want) {
                cfgOc96.disabled = true;
                if (lblOcStatus) lblOcStatus.textContent = `Switching to ${(cfgOcLevel && cfgOcLevel.value === '1') ? 120 : 96} MHz — board resets...`;
                await microTester.sendCommand(CMD_OC_SET, new Uint8Array([1, (cfgOcAuto && cfgOcAuto.checked) ? 1 : 0, (cfgOcLevel && cfgOcLevel.value === '1') ? 1 : 0]));
            } else {
                // Switching off clears the boot mode and resets the board
                // back to stock 84 MHz; its reconnect/OC_STATE reply re-syncs
                // the UI.
                cfgOc96.disabled = true;
                if (lblOcStatus) lblOcStatus.textContent = 'Switching to 84 MHz (stock) — board resets...';
                await microTester.sendCommand(CMD_OC_SET, new Uint8Array([0]));
                setTimeout(() => { if (cfgOc96) cfgOc96.disabled = false; }, 3000);
            }
        });
    }

    if (cfgOcAuto) {
        cfgOcAuto.addEventListener('change', async () => {
            if (!microTester.device) {
                cfgOcAuto.checked = !cfgOcAuto.checked;
                cfgOcAuto.disabled = false;
                if (lblOcStatus) lblOcStatus.textContent = 'Connect USB first';
                return;
            }
            // Preference only: firmware stores it, no reset/clock change.
            // Its OC_STATE reply re-syncs both checkboxes.
            const want = cfgOcAuto.checked;
            if (lblOcStatus) lblOcStatus.textContent = want
                ? 'Auto-start at power-on 96 MHz: ON'
                : 'Auto-start at power-on 96 MHz: OFF';
            await microTester.sendCommand(CMD_OC_SET, new Uint8Array([2, want ? 1 : 0, (cfgOcLevel && cfgOcLevel.value === '1') ? 1 : 0]));
            setTimeout(() => { if (cfgOcAuto) cfgOcAuto.disabled = false; }, 1500);
        });
    }

    if (cfgOcLevel) {
        cfgOcLevel.addEventListener('change', async () => {
            const lvl120 = cfgOcLevel.value === '1';
            if (!microTester.device) {
                if (lblOcStatus) lblOcStatus.textContent = 'Connect USB first';
                return;
            }
            if (cfgOc96 && cfgOc96.checked) {
                // Session is overclocked: switch level now (reset).
                cfgOc96.disabled = true;
                if (cfgOcAuto) cfgOcAuto.disabled = true;
                if (lblOcStatus) lblOcStatus.textContent = `Switching to ${lvl120 ? 120 : 96} MHz — board resets...`;
                await microTester.sendCommand(CMD_OC_SET, new Uint8Array([1, (cfgOcAuto && cfgOcAuto.checked) ? 1 : 0, lvl120 ? 1 : 0]));
            } else if (cfgOcAuto && cfgOcAuto.checked) {
                // Armed auto-start: update the armed level, no reset.
                if (lblOcStatus) lblOcStatus.textContent = `Auto-start level: ${lvl120 ? 120 : 96} MHz`;
                await microTester.sendCommand(CMD_OC_SET, new Uint8Array([2, 1, lvl120 ? 1 : 0]));
            }
            // Otherwise the selection is only remembered for the next toggle-ON.
        });
    }

    microTester.addDisconnectListener(() => {
        if (ocQueryTimer) { clearTimeout(ocQueryTimer); ocQueryTimer = null; }
        mtSetSystemClockHz(84000000);
        if (cfgOc96) cfgOc96.disabled = true;
        if (cfgOcAuto) cfgOcAuto.disabled = true;
        if (ocAutoField) ocAutoField.style.display = 'none';
        if (cfgOcLevel) cfgOcLevel.disabled = true;
        if (lblOcStatus) lblOcStatus.textContent = 'Disconnected — reconnect to read clock';
    });

    if(btnConnect) {
        btnConnect.addEventListener('click', async () => {
            if (microTester.device) {
                microTester.disconnect();
            } else {
                await microTester.connect();
            }
        });

        microTester.onConnect = () => {
            if(btnConnect) btnConnect.innerText = "Disconnect";
            if(statusText) statusText.innerText = (microTester.device && microTester.device.productName) || "Connected";
            if(statusDot) {
                statusDot.classList.add('connected');
                statusDot.classList.remove('disconnected');
            }
            if (cfgOc96) cfgOc96.disabled = true;
            if (cfgOcAuto) cfgOcAuto.disabled = true;
            if (ocAutoField) ocAutoField.style.display = 'none';
            if (cfgOcLevel) cfgOcLevel.disabled = true;
            if (lblOcStatus) lblOcStatus.textContent = 'Querying clock...';
            microTester.sendCommand(CMD_OC_GET);
            if (ocQueryTimer) clearTimeout(ocQueryTimer);
            ocQueryTimer = setTimeout(() => {
                if (lblOcStatus && lblOcStatus.textContent === 'Querying clock...') {
                    lblOcStatus.textContent = 'Clock query unsupported — assumed 84 MHz';
                }
            }, 1500);
        };

        microTester.onDisconnect = () => {
            if(btnConnect) btnConnect.innerText = "Connect USB";
            if(statusText) statusText.innerText = "Disconnected";
            if(statusDot) {
                statusDot.classList.remove('connected');
                statusDot.classList.add('disconnected');
            }
        };

        window.addEventListener('beforeunload', () => {
            if (microTester.device) microTester.disconnect();
        });
        window.addEventListener('pagehide', () => {
            if (microTester.device) microTester.disconnect();
        });
    }

});
