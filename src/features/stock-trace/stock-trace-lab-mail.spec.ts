import * as submission from '../mail/services/mail-submission';
import { StockTraceLabMail } from './stock-trace-lab-mail';

const enabled = {
  NODE_ENV: 'test',
  STOCK_RECEIPTS_SYNTHETIC: 'true',
  STOCK_TRACE_SYNTHETIC: 'true',
  STOCK_TRACE_MAIL_LAB: 'true',
};

afterEach(() => jest.restoreAllMocks());

it.each([
  { NODE_ENV: 'production' },
  { NODE_ENV: '' },
  { STOCK_TRACE_MAIL_LAB: undefined },
  { STOCK_TRACE_SYNTHETIC: undefined },
  { STOCK_RECEIPTS_SYNTHETIC: undefined },
])('refuses lab submission before invoking mail with %j', async (override) => {
  jest.replaceProperty(process, 'env', { ...enabled, ...override });
  const submit = jest.spyOn(submission, 'submitMail');
  await expect(new StockTraceLabMail().submit()).rejects.toMatchObject({ status: 404 });
  expect(submit).not.toHaveBeenCalled();
});

it('uses the approved template and fixed synthetic content/address through the fake', async () => {
  jest.replaceProperty(process, 'env', enabled);
  const submit = jest.spyOn(submission, 'submitMail');
  await new StockTraceLabMail().submit();
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      from: { name: 'Warehouse laboratory', address: 'stock-notice@example.invalid' },
      to: 'stock-notice@example.invalid',
      html: expect.stringContaining('Owner &lt;fixture&gt;'),
    }),
    expect.anything(),
  );
});
