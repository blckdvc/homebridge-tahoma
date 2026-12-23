import Device from './Device.js';
import Gateway from './Gateway.js';

export default interface Setup {
    gateways: Gateway[];
    devices: Device[];
}