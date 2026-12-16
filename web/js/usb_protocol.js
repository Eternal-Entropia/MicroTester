// WebUSB Protocol Handler for MicroTester

const MICROTESTER_VID = 0xCAFE; // Default TinyUSB VID

// Protocol constants (mirror protocol.h)
// MCU clocks -- mirror of firmware protocol.h MT_*_HZ (keep in sync).
const MT_SYSCLK_HZ = 84000000;
const MT_PCLK1_HZ = 42000000;
const MT_PCLK2_HZ = 84000000;
const MT_TIM2CLK_HZ = 84000000;
const MT_ADC_CLK_HZ = 42000000;
const MT_ADC_MAX_8B_HZ = 3818000;
const MT_FR_DIRECT_LIMIT_HZ = 1000000;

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

const PKT_VOLTMETER_DATA     = 0x10;
const PKT_OSCILLOSCOPE_DATA  = 0x12;
const PKT_SIGMA_DELTA_READY  = 0x35;
const PKT_SIGMA_DELTA_FREQ   = 0x36; // [freq_b0..3] really programmed (reply to CMD_SIGMA_DELTA_SINE)
const PKT_VREF_DATA          = 0x20;
const PKT_LOGIC_DATA         = 0x40;
const PKT_COMP_RESULT        = 0x50;
const PKT_COMP_ESR_TABLE     = 0x51;
const PKT_FR_DATA            = 0x60;
const PKT_SDR_WF             = 0x70; // [seq][meta][512 log-mag bins], meta bit0 = zone parity
const PKT_SDR_AUDIO          = 0x71; // [seq][meta][int8 samples @ fs/32]
const PKT_SDR_DDC            = 0x73; // [seq][meta][DDC snapshot]; meta: bit0 parity, bit1 = 16-bit,
                                     // bit2 = complex I/Q, bits3-4 = CIC R code (R = 32 >> code)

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
            if(statusText) statusText.innerText = "Connected";
            if(statusDot) {
                statusDot.classList.add('connected');
                statusDot.classList.remove('disconnected');
            }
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
