import { Command } from '../../overkiz-client/index.js';
import RollerShutter from '../RollerShutter.js';

export default class RTSGeneric extends RollerShutter {
    protected getTargetCommands(value) {
        if(value === 0) {
            return new Command('down');
        } else {
            return new Command('up');
        }
    }
}